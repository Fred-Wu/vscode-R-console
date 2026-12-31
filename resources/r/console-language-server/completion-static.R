# Static semantics belong to languageserver. This adapter reads its recovered
# syntax, binding history and inferred values without evaluating source.
# Unknown source bindings remain opaque, including when native analysis is absent.
console_native_formals <- function(symbol, index) {
    if ("formals" %in% names(symbol))
        return(list(formals = symbol$formals, unknown = is.null(symbol$signature)))
    # Released providers expose the same inert definition through their index
    # instead of a formals field. Reuse native metadata helpers, not source or
    # display-signature parsing. This is an API adapter, not syntax inference.
    value <- symbol$value
    if (!is.null(value$metadata)) {
        metadata <- languageserver:::member_namespace_index(index, value$metadata)
        if (!is.null(metadata)) index <- metadata
    }
    definition <- value$function_expr
    if (is.null(definition)) definition <- languageserver:::member_definition(index$definitions, value$function_key)
    if (isTRUE(value$function_key %in% index$native_factories))
        definition <- languageserver:::member_returned_function(definition)$fn
    known <- languageserver:::member_head(definition, "function")
    list(formals = if (known) definition[[2L]], unknown = !known)
}

# Navigation describes declarations throughout the document. Its function
# ranges provide an additional identity check while editing a definition;
# declarations elsewhere do not describe the binding visible at this cursor.
console_enclosing_source_function <- function(document, point, name) {
    line <- point$row + 1L
    column <- point$col + 1L
    declarations <- languageserver:::navigation_definitions(document$parse_data,
        line, column, name, "signature")
    # Both releases report inclusive, one-based code-point bounds here.
    # Compare in parser coordinates, before conversion to LSP UTF-16 offsets.
    syntax <- document$parse_data$syntax_data
    after_start <- syntax$line1[declarations] < line |
        (syntax$line1[declarations] == line & syntax$col1[declarations] <= column)
    before_end <- syntax$line2[declarations] > line |
        (syntax$line2[declarations] == line & syntax$col2[declarations] >= column)
    tail(declarations[after_start & before_end], 1L)
}

# The secondary lookup may be waiting for other package metadata even
# after it has identified the draft's type. Use that type only to validate
# members or signatures already supplied by the native completion request.
console_binding_unknown <- function(value, budget, inferred_member) {
    if (isTRUE(budget$exhausted)) return(TRUE)
    if (inferred_member && length(value$type)) return(FALSE)
    isTRUE(budget$transient) ||
        (!length(value$type) && is.null(value$function_expr) && is.null(value$function_key))
}

# Only a definite import before this read can account for a missing live
# binding. Reattaching an already loaded package cannot restore excluded names.
console_draft_import <- function(owner, at, index, document, workspace) {
    if (is.null(at) || owner %in% workspace$startup_packages) return(NULL)
    for (item in document$parse_data$member_data$imports) {
        expr <- item$expr
        if (isTRUE(item$uncertain) || length(expr) < 2L ||
            !identical(languageserver:::member_name(expr[[2L]]), owner)) next
        loader <- languageserver:::member_name(expr[[1L]])
        if (!isTRUE(loader %in% c("library", "require"))) next
        if (exists("member_import_visible", asNamespace("languageserver"), inherits = FALSE)) {
            if (!languageserver:::member_import_visible(item, index$document_bindings, at)) next
        } else if (length(expr) != 2L || !languageserver:::member_before(item$end, at) ||
            languageserver:::member_history_position(index$document_bindings[[loader]], item$start)) next
        return(if (isTRUE(item$qualified)) "qualified" else loader)
    }
    NULL
}

# Collect possible package reads in the recovered receiver definition. The
# provider determines which ones matter by inferring again with any conflicting
# names shadowed. This also covers aliases, unused defaults and nested closures.
console_draft_dependencies <- function(uri, workspace, document, point, method = FALSE) {
    # Native recovery retains inline arguments and the earlier statements
    # used to materialize local fields. Read its index without inferring the
    # receiver again.
    data <- document$parse_data$member_data
    if (is.null(data)) return(FALSE)
    if (method) {
        location <- languageserver:::member_call_location(document, point)
        point <- location$point
        cursor <- location$cursor
    } else cursor <- languageserver:::member_cursor(document, point)
    if (is.null(cursor)) return(FALSE)
    recovered <- languageserver:::member_recover_scope(document, point, cursor, data)
    if (!length(recovered$parsed)) return(FALSE)
    position <- c(point$row, point$col)
    index <- languageserver:::member_context_index(workspace, uri, document, position, recovered$parsed)
    block <- as.call(c(list(as.name("{")), as.list(recovered$parsed)))
    console_expression_dependencies(block, index, position, document, workspace)
}

# Use the same bounded dependency walk for a draft and for the part of a
# method chain inferred from a live value. The latter uses the owner's index
# and an already verified instance binding.
console_expression_dependencies <- function(expr, index, position, document, workspace, instance = NULL) {
    dependencies <- list()
    provider <- asNamespace("languageserver")
    history_at <- get0("member_history_at", provider, inherits = FALSE)
    attached_root <- get0("member_attached_root", provider, inherits = FALSE)
    visited <- new.env(parent = emptyenv())
    remaining <- 512L
    visit <- function(expr, at, locals = character(), callable = FALSE, depth = 0L) {
        remaining <<- remaining - 1L
        if (remaining < 0L || depth > 48L) return(FALSE)
        if (is.symbol(expr)) {
            key <- as.character(expr)
            if (!nzchar(key) || key %in% locals) return(TRUE)
            history <- index$document_bindings[[key]]
            if (length(history)) {
                # Providers with reference aliases can record writes through
                # another name. Use their merged history at the read position.
                if (!is.null(history_at)) history <- history_at(history, at)
                i <- languageserver:::member_history_position(history, at)
                # Each field write augments the preceding value. Follow the
                # writes back to the last complete definition at this read.
                while (i > 0L) {
                    entry <- history[[i]]
                    # Each right-hand side has a fixed scope at its definition.
                    # Reuse its dependencies while still following earlier writes.
                    binding <- paste(c(key, entry$end), collapse = ":")
                    if (!isTRUE(visited[[binding]])) {
                        if (!visit(entry$expr, entry$start, depth = depth + 1L))
                            return(FALSE)
                        visited[[binding]] <- TRUE
                    }
                    if (is.null(entry$first_write)) return(TRUE)
                    at <- entry$start
                    i <- i - 1L
                }
            }
            root <- if (is.null(attached_root)) index$attached_roots[[key]] else attached_root(index, key, at)
            owner <- if (length(root$member_package)) root$member_package else root$metadata
            if (!is.null(instance)) {
                if (callable && key %in% c("(", "[", "[[", "@")) owner <- "base"
                else if (!is.null(index$definitions[[key]])) owner <- index$package
            }
            # Native constructors can be inferred without a namespace snapshot.
            if (is.null(owner) && key %in% languageserver:::member_base_intrinsics) {
                if (exists(key, baseenv(), inherits = FALSE)) owner <- "base"
                else if (key %in% getNamespaceExports("utils")) owner <- "utils"
                else return(FALSE)
            }
            if (is.null(owner)) return(TRUE)
            id <- paste0(if (callable) "f" else "v", key)
            dependency <- list(name = key, packageName = owner, callable = callable)
            if (is.null(instance) && (is.null(dependencies[[id]]) || !is.null(dependencies[[id]]$draftImport)))
                dependency$draftImport <- console_draft_import(owner, at, index, document, workspace)
            dependencies[[id]] <<- dependency
            return(length(dependencies) <= 16L)
        }
        if (!is.call(expr)) return(TRUE)
        op <- if (is.symbol(expr[[1L]])) as.character(expr[[1L]]) else ""
        if (op %in% c("::", ":::", "quote", "expression")) return(TRUE)
        if (op %in% c("$", "@")) {
            # Native dollar-class inspection already validated the final $.
            if (!is.null(instance) && op == "@" && !visit(expr[[1L]], at, locals, TRUE, depth + 1L)) return(FALSE)
            return(visit(expr[[2L]], at, locals, depth = depth + 1L))
        }
        if (op == "{") {
            if (length(expr) - 1L > remaining) return(FALSE)
            # The provider distinguishes complete local redefinitions from
            # writes through a field. Only a complete assignment introduces
            # a new local after its right-hand side has been read.
            assigned <- languageserver:::member_scope_index(expr)$assigned
            for (i in seq_along(assigned)) {
                child <- expr[[i + 1L]]
                local <- assigned[[i]]
                if (nzchar(local)) child <- child[[3L]]
                if (!visit(child, at, locals, depth = depth + 1L)) return(FALSE)
                if (nzchar(local)) locals <- union(locals, local)
            }
            return(TRUE)
        }
        if (op == "function") {
            formals <- expr[[2L]]
            locals <- union(locals, names(formals))
            for (i in seq_along(formals)) {
                if (!visit(formals[[i]], at, locals, depth = depth + 1L)) return(FALSE)
            }
            return(visit(expr[[3L]], at, locals, depth = depth + 1L))
        }
        for (i in seq_along(expr)) {
            if (!visit(expr[[i]], at, locals, i == 1L, depth + 1L)) return(FALSE)
        }
        TRUE
    }
    if (!visit(expr, position, as.character(instance))) return(FALSE)
    if (length(dependencies)) unname(dependencies)
}

console_source_binding <- function(name, uri, workspace, document, point, location = NULL,
    inferred_member = FALSE) {
    if (!is.character(name) || length(name) != 1L || is.na(name) || !nzchar(name) ||
        !exists("member_resolve_cursor", asNamespace("languageserver"), inherits = FALSE) ||
        !exists("member_infer", asNamespace("languageserver"), inherits = FALSE))
        return(list(unknown = TRUE))
    # A symbol cursor asks the native recovery engine for the lexical scope at
    # this position. The same engine owns unfinished syntax, shadowing and budgets.
    if (!is.null(location)) {
        point <- location$point
        cursor <- location$cursor
        cursor$accessor <- NULL
    } else {
        # Use the native token range so a partial name is replaced as a token,
        # rather than concatenating a scope sentinel onto its spelling.
        token <- document$detect_token(point)
        start <- token$range$start$col
        end <- token$range$end$col
        cursor <- list(operator = start + 1L, operator_row = point$row,
            start = start, end = end, accessor = NULL,
            before = substr(document$line0(point$row), 1L, start))
    }
    resolved <- languageserver:::member_resolve_cursor(uri, workspace, document, point, cursor)
    if (is.null(resolved)) {
        # Recovery can decline a literal cursor even though native navigation
        # still knows the receiver's declaration. Only trust a current outline.
        current <- identical(document$version, document$parse_data$version)
        declaration <- if (current) languageserver:::navigation_definitions(document$parse_data,
            point$row + 1L, point$col + 1L, name, last = TRUE)
        return(list(unknown = TRUE, source_binding = length(declaration) > 0L))
    }
    fields <- resolved$value$fields
    history <- resolved$index$document_bindings[[name]]
    at <- resolved$bindings$.__member_position__
    has_binding <- name %in% names(fields) || name %in% names(resolved$bindings) ||
        (length(history) && (is.null(at) || languageserver:::member_history_position(history, at) > 0L))
    declaration <- console_enclosing_source_function(document, point, name)
    # A declaration currently being edited can be indexed before its binding
    # takes effect. Preserve that uncertainty using the provider's ranges.
    # Entries wholly after the cursor cannot establish a current source binding.
    editing_binding <- any(vapply(history, function(entry)
        languageserver:::member_before(entry$start, c(point$row, point$col)) &&
        languageserver:::member_before(c(point$row, point$col), entry$end), logical(1)))
    # Pending inference does not erase source identity already in the index.
    # Keep blocking a stale live namesake while native metadata is loading.
    if (isTRUE(resolved$budget$exhausted) || isTRUE(resolved$budget$transient))
        return(list(unknown = TRUE,
            source_binding = isTRUE(has_binding) || editing_binding || length(declaration) > 0L))
    if (!has_binding) {
        # Native navigation can know a source declaration that inference has
        # not resolved yet (for example while editing its body). Preserve that
        # identity without substituting an older runtime/package signature.
        return(if (length(declaration) || editing_binding)
            list(unknown = TRUE, source_binding = TRUE) else NULL)
    }
    bindings <- resolved$bindings
    bindings[names(fields)] <- fields
    value <- languageserver:::member_infer(as.name(name), resolved$index,
        bindings, budget = resolved$budget)
    # Native navigation and inference must agree before we use a callable.
    # A conflict is opaque; resolving it belongs upstream, not in a second
    # console scope walker (notably while editing a recursive redefinition).
    # A partial navigation outline omits unfinished scopes; only compare a
    # complete parse with the recovered inference context.
    if (length(declaration) && !isTRUE(document$parse_data$parse_error)) {
        symbol <- languageserver:::member_symbol_info(name, value, value$function_key, resolved$index)
        signature <- languageserver:::navigation_signature(document, document$parse_data, declaration, name)
        if (!is.null(symbol$signature) && !identical(symbol$signature, signature))
            return(list(unknown = TRUE, source_binding = TRUE))
    }
    unknown <- console_binding_unknown(value, resolved$budget, inferred_member)
    list(value = value, index = resolved$index, source_binding = TRUE, unknown = unknown)
}

console_call_binding <- function(document, point, name, uri, workspace,
    inferred_member = FALSE) {
    # Resolve a binding in the call site's lexical scope, including quoted
    # arguments. Native call detection owns the position and token boundaries.
    location <- if (exists("member_call_location", asNamespace("languageserver"), inherits = FALSE))
        languageserver:::member_call_location(document, point, symbols = TRUE)
    console_source_binding(name, uri, workspace, document, point, location,
        inferred_member = inferred_member)
}

console_source_function <- function(document, point, name, uri, workspace, params = NULL) {
    # At a literal argument the native symbol cursor can miss a backtick name.
    # Use the complete token selected by the console in the same document.
    binding <- if (is.list(params$rConsoleQuotedCallStart)) {
        start <- document$from_lsp_position(params$rConsoleQuotedCallStart)
        line <- document$line0(start$row)
        end <- start$col + nchar(params$rConsoleCall)
        if (!identical(substr(line, start$col + 1L, end), params$rConsoleCall)) return(list(unknown = TRUE))
        cursor <- list(operator_row = start$row, operator = start$col + 1L,
            start = start$col, end = end, token = name, before = substr(line, 1L, start$col))
        console_source_binding(name, uri, workspace, document, point,
            list(point = list(row = start$row, col = end), cursor = cursor))
    } else console_call_binding(document, point, name, uri, workspace)
    if (is.null(binding) || isTRUE(binding$unknown)) return(binding)
    # The provider owns aliases, closures, return shapes and catalog signatures.
    # A non-callable draft binding still shadows an older live/package function.
    symbol <- languageserver:::member_symbol_info(name, binding$value,
        binding$value$function_key, binding$index)
    c(console_native_formals(symbol, binding$index), list(source_binding = TRUE))
}

console_source_overrides_opaque <- function(binding) {
    isTRUE(binding$source_binding) && !isTRUE(binding$unknown)
}

# The native resolver already knows source-defined member functions. Reuse its
# function syntax to expose formals without evaluating the receiver or its body.
console_member_function <- function(uri, workspace, document, point, root, source_root) {
    if (identical(root, "")) return(list(unknown = TRUE))
    if (!exists("member_call_location", asNamespace("languageserver"), inherits = FALSE)) return(NULL)
    location <- languageserver:::member_call_location(document, point)
    if (is.null(location)) return(NULL)
    resolved <- languageserver:::member_resolve_cursor(uri, workspace, document,
        location$point, location$cursor, location$cursor$token)
    if (is.null(resolved) || isTRUE(resolved$budget$exhausted) || isTRUE(resolved$budget$transient))
        return(list(unknown = TRUE))
    # Root provenance is resolved at the call site. The member result can carry
    # a closure's earlier binding position, so reuse the independent root proof.
    if (!is.null(source_root) && isTRUE(source_root$unknown))
        return(list(unknown = TRUE, source_binding = isTRUE(source_root$source_binding)))
    history <- if (!is.null(root)) resolved$index$document_bindings[[root]] else NULL
    at <- resolved$bindings$.__member_position__
    source_binding <- !is.null(source_root) || (!is.null(root) &&
        (root %in% names(resolved$bindings) || (length(history) &&
            (is.null(at) || languageserver:::member_history_position(history, at) > 0L))))
    # Reuse native callable metadata directly. Do not deparse/reparse a
    # display signature or maintain a separate method/constructor resolver.
    symbol <- languageserver:::member_symbol_info(".r_console_callable", resolved$value,
        resolved$value$function_key, resolved$index)
    signature <- symbol$signature
    if (!is.character(signature) || length(signature) != 1L || is.na(signature) ||
        nchar(signature, type = "bytes") > 65536L) {
        # A source-defined factory can have an unknown result while still
        # shadowing a live object. Reuse native binding history even when the
        # recovered syntax contains only the unfinished call at the cursor.
        if (source_binding) return(list(unknown = TRUE, source_binding = TRUE))
        return(NULL)
    }
    c(console_native_formals(symbol, resolved$index), list(source_binding = source_binding))
}

# Follow only the receiver side of calls and selectors. Check each binding
# that determines the inspected value. Field labels and literal indices do
# not look up variables, even when their spelling matches a draft binding.
console_receiver_path <- function(receiver, inspected, root) {
    path <- integer()
    selected <- NULL
    bindings <- "$"
    for (i in seq_len(64L)) {
        if (identical(receiver, inspected)) selected <- path
        if (is.symbol(receiver)) {
            if (is.null(selected) || !identical(receiver, as.name(root))) return(NULL)
            return(list(path = selected, bindings = unique(c(root, bindings))))
        }
        if (!is.call(receiver)) return(NULL)
        head <- receiver[[1L]]
        if (is.call(head)) {
            next_index <- 1L
        } else {
            if (!is.symbol(head) || !as.character(head) %in% c("$", "@", "[[", "[", "(")) return(NULL)
            operator <- as.character(head)
            bindings <- c(bindings, operator)
            if (!is.null(selected) && operator %in% c("[[", "[") && is.symbol(receiver[[3L]]))
                bindings <- c(bindings, as.character(receiver[[3L]]))
            next_index <- 2L
        }
        path <- c(path, next_index)
        receiver <- receiver[[next_index]]
    }
    NULL
}

# Join the inspected receiver to the matching installed namespace.
# Use only the server's prepared index and request-local bindings. No accessor
# or constructor is evaluated and nothing is added to the user's document.
console_workspace_member <- function(schema, uri, workspace, document, point) {
    pkg <- schema$packageName
    classes <- unlist(schema$classes, use.names = FALSE)
    if (!length(classes)) return(NULL)
    arguments <- identical(schema$kind, "argument")
    location <- if (arguments) languageserver:::member_call_location(document, point) else
        list(point = point, cursor = languageserver:::member_cursor(document, point))
    cursor <- location$cursor
    if (!identical(cursor$accessor, "$")) return(NULL)
    recovered <- languageserver:::member_recover_scope(document, location$point, cursor,
        document$parse_data$member_data)
    path <- languageserver:::member_cursor_path(recovered$parsed, recovered$sentinel, "$")
    if (!length(path)) return(NULL)
    receiver <- recovered$parsed[[path]][[2L]]

    direct <- identical(schema$kind, "member")
    inspected <- str2lang(schema$expression)
    selection <- console_receiver_path(receiver, inspected, schema$root)
    if (is.null(selection)) return(NULL)
    for (binding in selection$bindings) {
        if (!is.null(console_source_binding(binding, uri, workspace, document, point, location))) return(NULL)
    }
    root <- !length(selection$path)
    if (direct && !root) return(NULL)
    primary <- classes[[1L]]
    # An instance-bound closure already supplies its own formal names,
    # including when the installed accessor belongs to a parent class.
    if (arguments && root) for (method in schema$boundMethods) {
        if (identical(method$name, cursor$token)) {
            return(list(signature = console_stored_formals(method$parameters), token = cursor$token))
        }
    }
    if (!is.null(schema$dispatchIndex)) return(NULL)
    metadata <- workspace$member_metadata
    if (is.function(metadata$has) && !metadata$has(pkg)) return(list(pending = TRUE))
    owner <- if (is.function(metadata$view)) metadata$view(pkg) else metadata$get(pkg)
    if (!identical(owner$package, pkg) ||
        !identical(as.character(package_version(owner$identity$version)), as.character(package_version(schema$version))) ||
        !identical(owner$classes[[primary]], classes) ||
        !identical(normalizePath(owner$identity$path, mustWork = TRUE),
            normalizePath(schema$packagePath, mustWork = TRUE))) return(NULL)

    methods <- owner$members[[primary]]
    # Live storage takes precedence over virtual methods from the package.
    stored <- unlist(schema$storedNames, use.names = FALSE)
    allowed <- setdiff(names(methods), stored)
    methods <- methods[names(methods) %in% allowed]
    if (direct) {
        # The direct list already has the live fields. Apply the
        # provider's completion limit only to eligible method edits.
        methods <- methods[!is.na(methods)]
    } else {
        methods[stored] <- NA_character_
    }

    # Supply the current instance to the server for this request only.
    index <- list2env(as.list(owner), parent = emptyenv())
    index$cache <- new.env(parent = emptyenv())
    instance <- paste0(".__r_console_instance__.", primary)
    index$members[[instance]] <- methods
    index$classes[[instance]] <- classes
    budget <- languageserver:::member_request_budget()
    value <- languageserver:::member_value(type = instance, classes = classes, member_package = pkg)
    # Supply immediate field types to the package's method bodies. Only the
    # owner index can interpret the ordered class vector from the live snapshot.
    if (!root) for (field in schema$fieldClasses) {
        field_classes <- unlist(field$classes, use.names = FALSE)
        type <- field_classes[[1L]]
        if (identical(owner$classes[[type]], field_classes)) {
            value$fields[[field$name]] <- languageserver:::member_value(type = type,
                classes = field_classes, member_package = pkg)
        }
    }
    # Bind only the selected instance. A reference to its container elsewhere
    # in the method call must retain its own meaning.
    name <- schema$root
    if (!root && !is.symbol(inspected)) {
        name <- tail(make.unique(c(all.names(receiver), ".__r_console_receiver__")), 1L)
        receiver[[selection$path]] <- as.name(name)
    }
    bindings <- setNames(list(value), name)
    dependencies <- NULL
    if (!root) {
        dependencies <- console_expression_dependencies(receiver, index,
            c(location$point$row, location$point$col), document, workspace, name)
        if (identical(dependencies, FALSE)) return(NULL)
        # Draft bindings (including the client's retry with masked names)
        # are opaque inputs. Re-infer to retain results independent of them.
        for (dependency in dependencies) {
            key <- dependency$name
            if (!is.null(console_source_binding(key, uri, workspace, document, point, location)))
                bindings[[key]] <- languageserver:::member_value(reason = "unsupported")
        }
        dependencies <- Filter(function(dep) !dep$name %in% names(bindings), dependencies)
        value <- languageserver:::member_infer(receiver, index, bindings, budget = budget)
    }
    if (!length(value$type) || isTRUE(budget$exhausted)) return(NULL)
    if (arguments) {
        index <- languageserver:::member_package_context(index, value$member_package)
        members <- languageserver:::member_members(value, index, bindings)
        if (!cursor$token %in% names(members)) return(NULL)
        key <- members[[cursor$token]]
        shape <- value$fields[[cursor$token]]
        if (!is.na(key)) shape$function_key <- key
        symbol <- languageserver:::member_symbol_info(cursor$token, shape, key, index)
        signature <- console_native_formals(symbol, index)
        if (!isTRUE(signature$unknown)) return(list(signature = signature, token = cursor$token,
            dependencies = dependencies))
        return(NULL)
    }
    resolved <- list(value = value, index = index, bindings = bindings, budget = budget)
    limit <- languageserver:::lsp_settings$get("max_completions")
    items <- if ("resolved" %in% names(formals(languageserver:::member_completion))) {
        languageserver:::member_completion(uri, workspace, document, point, TRUE, limit,
            cursor = cursor, resolved = resolved)
    } else {
        # 0.3.22 exposes the member table and symbol information separately.
        # Use the console's ordinary replacement range for this token.
        index <- languageserver:::member_package_context(index, value$member_package)
        members <- languageserver:::member_members(value, index, bindings)
        labels <- names(members)
        matches <- labels[languageserver:::fuzzy_find(labels, cursor$token)]
        keep <- languageserver:::completion_select_indices(matches, matches, cursor$token, limit)
        following <- substring(document$line0(point$row), cursor$end + 1L)
        lapply(matches[keep], function(label) {
            key <- members[[label]]
            symbol <- languageserver:::member_symbol_info(label, value$fields[[label]], key, index)
            method <- !is.na(key) || !is.null(symbol$signature)
            spelling <- languageserver:::quote_completion_name(label)
            list(label = label, kind = if (method) languageserver:::CompletionItemKind$Method else
                languageserver:::CompletionItemKind$Field, detail = symbol$signature,
                insertText = if (method && !startsWith(trimws(following), "(")) paste0(spelling, "()") else spelling,
                data = list(type = "member", package = pkg))
        })
    }
    incomplete <- isTRUE(attr(items, "truncated")) || isTRUE(budget$exhausted) || length(items) >= limit
    if (direct) items <- Filter(function(item) item$label %in% allowed &&
        identical(item$kind, languageserver:::CompletionItemKind$Method), items)
    list(items = items, incomplete = incomplete, dependencies = dependencies)
}
