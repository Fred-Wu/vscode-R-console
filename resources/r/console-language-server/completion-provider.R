# Native completion owns semantic inference; supplements cover console-specific gaps.
# Only inspect installed method metadata in the separate language-server process.
# A class hint comes from a stored global binding: never evaluate a draft
# receiver, an index expression, an extraction method, or a default value.
console_subscript_completion <- function(params, workspace, uri) {
    klass <- params$rConsoleSubscriptClass
    if (!identical(params$rConsoleSubscriptOperator, "[") ||
        !is.character(klass) || length(klass) != 1L || is.na(klass) ||
        !klass %in% c("data.table", "data.frame") ||
        !is.null(params$rConsoleSubscriptArgument)) return(list())
    tags <- params$rConsoleSubscriptTags
    if (!is.list(tags) || length(tags) == 0L || length(tags) > 32L ||
        sum(vapply(tags, is.null, logical(1L))) != 1L ||
        !all(vapply(tags, function(tag) is.null(tag) ||
            (is.character(tag) && length(tag) == 1L && !is.na(tag) &&
                nchar(tag, type = "bytes") <= 4096L), logical(1L)))) return(list())

    pkg <- if (identical(klass, "data.table")) "data.table" else "base"
    method <- paste0("[.", klass)
    installed_formals <- tryCatch(workspace$get_formals(method, pkg, exported_only = FALSE, uri = uri),
        error = function(e) NULL)
    parameters <- list()
    if (is.pairlist(installed_formals) && length(installed_formals) <= 128L) {
        signature <- console_source_signature(list(formals = installed_formals), uri)
        parameters <- lapply(signature, function(item) {
            item$data$type <- "subscript_parameter"
            item
        })
        # Receiver fills the method's x formal. Each bracket slot after it is
        # inert syntax, including positional slots left blank by the user.
        parameters <- console_valid_argument_items(parameters, c(list(""), tags), signature)
    }

    specials <- list()
    if (identical(klass, "data.table")) {
        ns <- tryCatch(workspace$get_namespace(pkg, uri = uri), error = function(e) NULL)
        exports <- tryCatch(if (is.null(ns)) character() else
            ns$get_symbols(want_functs = FALSE, exported_only = TRUE),
            error = function(e) character())
        # Exported non-function uppercase dot names come from installed package
        # metadata, not a hardcoded list or source-only inferred variables.
        names <- head(grep("^\\.[A-Z][A-Z0-9]*$", exports, value = TRUE), 64L)
        specials <- lapply(names, function(name) list(
            label = name, kind = languageserver:::CompletionItemKind$Field,
            detail = "{data.table}", data = list(type = "subscript_special")))
    }
    c(parameters, specials)
}

# Diagnostic metadata only: preserve the native inference and candidate list.
# Reasons are a bounded vocabulary, never source text or exception messages.
console_static_unavailable_reason <- function(resolved) {
    if (isTRUE(resolved$budget$exhausted)) return("analysis-limit")
    if (isTRUE(resolved$budget$transient)) return("analysis-pending")
    reason <- resolved$value$reason
    if (isTRUE(reason %in% c("unresolved_dollar_dispatch", "unresolved_subset_dispatch")))
        return("unresolved-dispatch")
    if (isTRUE(reason %in% c("budget", "snapshot_budget", "snapshot_depth",
        "s4_slot_limit", "s7_property_limit"))) return("analysis-limit")
    if (isTRUE(reason %in% c("cycle", "alias_cycle", "recursion", "binding_cycle",
        "binding_recursion", "inheritance_cycle", "s4_cycle", "s7_recursion"))) return("inference-cycle")
    if (is.null(resolved$value) || !length(resolved$value$type)) return("receiver-unresolved")
    NULL
}

# Native completion is not validated against console-specific binding,
# argument and receiver constraints until the supplement succeeds. On failure
# discard candidates and metadata; a later request can retry.
console_unverified_completion <- function(reply, reason = "request-failed") {
    reply$result <- list(items = list(), isIncomplete = TRUE,
        rConsoleMemberResolved = FALSE, rConsoleArgumentsResolved = FALSE,
        rConsoleStaticUnavailableReason = reason)
    reply
}

console_supplement_completion <- function(reply, self, params) {
    textDocument <- params$textDocument
    uri <- languageserver:::uri_escape_unicode(textDocument$uri)
    workspace <- self$get_workspace(uri)
    document <- workspace$documents$get(uri)
    if (is.null(document)) return(console_unverified_completion(reply, "document-unavailable"))
    if (is.null(reply$result)) reply$result <- list(items = list(), isIncomplete = FALSE)

    point <- document$from_lsp_position(params$position)
    static_analysis <- isTRUE(params$rConsoleStaticAnalysis)
    schema <- if (static_analysis && !is.null(params$rConsoleRuntimeSchema))
        tryCatch(console_workspace_member(params$rConsoleRuntimeSchema, uri, workspace, document, point),
            error = function(e) NULL)
    if (isTRUE(schema$pending)) return(console_unverified_completion(reply, "analysis-pending"))
    if (!is.null(schema$items)) {
        reply$result <- list(items = schema$items, isIncomplete = schema$incomplete, rConsoleMemberResolved = TRUE)
        reply$result$rConsoleDependencies <- schema$dependencies
        return(reply)
    }
    if (identical(params$rConsoleRuntimeSchema$kind, "member"))
        return(console_unverified_completion(reply, "receiver-unresolved"))
    has_members <- any(vapply(reply$result$items, function(item)
        identical(item$data$type, "member") && is.null(item$data$parameter), logical(1)))
    member_arguments <- any(vapply(reply$result$items, console_is_member_argument, logical(1)))
    native_arguments <- member_arguments || any(vapply(reply$result$items, function(item)
        isTRUE(item$data$type %in% c("s3_parameter", "s3_argument_value")), logical(1)))
    native_signature <- if (native_arguments) console_native_signature(reply$result$items, uri) else NULL
    has_member_signature <- member_arguments && !is.null(native_signature)
    opaque <- !is.null(params$rConsoleOpaqueFunction) && is.null(schema)
    binding <- if (static_analysis && opaque && is.list(params$rConsoleOpaqueFunctionPosition))
        console_source_binding(params$rConsoleOpaqueFunction, uri, workspace, document,
            document$from_lsp_position(params$rConsoleOpaqueFunctionPosition),
            inferred_member = has_members || has_member_signature)
    if (static_analysis && opaque && !console_source_overrides_opaque(binding)) {
        reply$result$items <- list()
        reply$result$isIncomplete <- TRUE
        reply$result$rConsoleMemberResolved <- FALSE
        reply$result$rConsoleStaticUnavailableReason <- "receiver-unresolved"
        return(reply)
    }
    # Ask the native resolver whether an empty member list is authoritative.
    # This uses its cached receiver and avoids probing stale live objects when
    # the current source defines an empty list or the prefix has no matches.
    if (static_analysis && has_members) {
        reply$result$rConsoleDependencies <- console_draft_dependencies(uri, workspace, document, point)
        reply$result$rConsoleMemberResolved <- TRUE
    } else if (static_analysis && !length(reply$result$items)) {
        cursor <- if (exists("member_cursor", asNamespace("languageserver"), inherits = FALSE) &&
            exists("member_resolve_cursor", asNamespace("languageserver"), inherits = FALSE))
            languageserver:::member_cursor(document, point) else NULL
        reason <- "unsupported-context"
        if (!is.null(cursor)) {
            resolved <- languageserver:::member_resolve_cursor(uri, workspace, document, point, cursor)
            reply$result$rConsoleMemberResolved <- !is.null(resolved$value) &&
                (length(resolved$value$type) > 0L || identical(resolved$value$reason, "unresolved_dollar_dispatch"))
            reason <- console_static_unavailable_reason(resolved)
        }
        # A known empty list or a prefix with no matches is still resolved.
        # Inferred candidates take precedence over an uncertain receiver shape.
        reply$result$rConsoleStaticUnavailableReason <- reason
    }

    if (static_analysis && !has_members && is.character(params$rConsoleDataObject) &&
        length(params$rConsoleDataObject) == 1L) {
        root <- tryCatch(str2lang(params$rConsoleDataObject), error = function(e) NULL)
        while (is.call(root) && is.symbol(root[[1L]]) && as.character(root[[1L]]) %in% c("$", "@", "[[")) root <- root[[2L]]
        # An unexecuted source binding is not the same object as a live namesake.
        if (is.symbol(root) && isTRUE(console_source_binding(as.character(root), uri, workspace,
            document, point)$source_binding)) {
            reply$result$rConsoleMemberResolved <- TRUE
        }
    }

    call <- console_call_identity(params$rConsoleCall)
    member_call <- !is.null(call) && call$accessor %in% c("$", "@")
    method_root <- if (member_call) console_call_root(params$rConsoleCall, include_calls = TRUE) else NULL
    workspace_method <- member_call && !is.null(schema$signature) &&
        identical(call$token, schema$token) && identical(method_root, params$rConsoleRuntimeSchema$root)
    source_root <- if (static_analysis && member_call && !workspace_method && !is.null(method_root))
        console_call_binding(document, point, method_root, uri, workspace,
            inferred_member = has_member_signature) else NULL
    runtime_method <- if (member_call) console_runtime_arguments(params) else NULL
    runtime_method_evidence <- member_call && (!is.null(runtime_method) ||
        isTRUE(params$rConsoleRuntimeArgumentsRefused))
    native_member <- static_analysis && member_call && has_member_signature &&
        !isTRUE(source_root$unknown) && (!runtime_method_evidence || isTRUE(source_root$source_binding)) &&
        !identical(method_root, "")
    member_source <- if (static_analysis && member_call && !workspace_method && !native_member)
        console_member_function(uri, workspace, document, point, method_root, source_root) else NULL
    # An indexed virtual method has a signature even when runtime traversal
    # would require running the package's accessor. Match the exact call head.
    if (workspace_method) {
        member_source <- schema$signature
        native_arguments <- FALSE
        runtime_method_evidence <- FALSE
    }
    # Only an editable source binding can supersede a verified live signature
    # or refusal. A package catalog may describe a shadowed namesake.
    if (runtime_method_evidence && is.null(source_root) &&
        !isTRUE(member_source$source_binding) && !isTRUE(member_source$unknown)) {
        member_source <- NULL
        native_arguments <- FALSE
    }
    # A current source binding (including an unresolved factory or a formal)
    # must not borrow arguments from an older, same-named live object.
    source_method_root <- static_analysis && (native_member || !is.null(member_source) || !is.null(source_root))
    if (source_method_root) reply$result$rConsoleRuntimeArgumentsIgnored <- TRUE
    # Static source inference is explicitly opt-in. Live console signatures take
    # precedence in normal console mode regardless of native package inference.
    source <- if (is.null(call) || !is.null(call$package) || !static_analysis) NULL else if (member_call) {
        if (native_arguments && !isTRUE(member_source$unknown)) NULL else member_source
    } else console_source_function(document, point, call$token, uri, workspace, params)
    source_is_static <- !is.null(source)
    if (source_is_static) reply$result$rConsoleRuntimeArgumentsIgnored <- TRUE
    runtime <- if (is.null(source) && !is.null(call) && is.null(call$package)) {
        if (member_call) {
            if (!source_method_root) runtime_method else NULL
        } else {
            parsed <- console_parse_signature(params$rConsoleRuntimeSignature)
            if (!is.null(parsed)) list(formals = parsed[[2L]]) else console_runtime_arguments(params)
        }
    } else NULL
    if (is.null(source) && is.null(runtime) && !source_method_root &&
        isTRUE(params$rConsoleRuntimeArgumentsRefused)) runtime <- list(unknown = TRUE)
    if (!is.null(runtime)) {
        source <- runtime
        reply$result$rConsoleWorkspaceFunction <- TRUE
    } else if (is.null(source) && !is.null(params$rConsoleRuntimeSignature)) {
        # A truncated workspace signature still identifies a live binding.
        source <- list(unknown = TRUE)
    }
    # Cached workspace signatures override package inference; unsubmitted source
    # definitions have precedence only in the opt-in static analysis mode.
    native_arguments <- native_arguments && is.null(source)
    parameters <- if (source_is_static && !member_call) {
        Filter(function(item) identical(item$data$type, "parameter") &&
            identical(item$data$uri, uri) && identical(item$data$funct, call$token), reply$result$items)
    } else list()
    signature <- if (!is.null(source)) console_source_signature(source, uri, parameters) else NULL
    if (source_is_static) reply$result$rConsoleLocalFunction <- TRUE
    if (native_arguments) {
        reply$result$rConsoleNativeArguments <- TRUE
        signature <- native_signature
        # Member completions carry their signature in data. Keep the same
        # parameter presentation as console and package functions.
        if (member_arguments) {
            reply$result$items <- console_member_parameters(reply$result$items, signature,
                params$rConsoleArgumentTags, document$detect_token(point, forward = FALSE)$token)
        }
    }
    if (!is.null(call) && !member_call && !native_arguments && is.null(source)) {
        signature <- console_package_signature(reply$result, call, document, point, uri, workspace)
    }
    if (source_method_root && !is.null(signature))
        reply$result$rConsoleDependencies <- if (workspace_method) schema$dependencies else
            console_draft_dependencies(uri, workspace, document, point, method = TRUE)
    if (member_call || source_is_static) {
        reply$result$rConsoleArgumentsResolved <- !is.null(signature)
        reply$result$rConsoleStaticUnavailableReason <- if (is.null(signature))
            if (member_call) "method-arguments-unavailable" else "receiver-unresolved" else NULL
    }
    if (is.null(call) && !is.null(params$rConsoleCall)) {
        # A name accepted by the frontend lexer may be invalid in R's locale
        # (notably unquoted supplementary Unicode characters on Windows).
        # Never retain arguments from a suffix detected as a different call.
        reply$result$items <- Filter(function(item) !console_is_argument_item(item), reply$result$items)
    } else if (!native_arguments && !is.null(call) && (!member_call || !is.null(source))) {
        detected <- document$detect_call(point)
        value_mode <- is.character(params$rConsoleArgument) && length(params$rConsoleArgument) == 1L
        same_call <- identical(call$token, detected$token) && identical(call$package, detected$package) &&
            identical(call$accessor, detected$accessor)
        if (!is.null(source) || value_mode || !same_call) {
            # Resolve parameters with the same workspace/provider as ordinary
            # completion, using the lexer-selected head without rewriting code
            # or evaluating the user's function or argument expressions.
            token <- if (value_mode) params$rConsolePrefix else document$detect_token(point, forward = FALSE)$token
            parameters <- if (!value_mode) Filter(function(item) languageserver:::match_with(item$label, token), signature)
            if (!is.null(source)) {
                # The protocol cannot accept live formals. Use the package's
                # own literal extractor and item builder for these signatures.
                values <- unlist(lapply(names(source$formals), function(name) {
                    languageserver:::argument_value_items(
                        languageserver:::extract_default_values(source$formals[[name]]),
                        call$token, NULL, name, token, uri)
                }), recursive = FALSE, use.names = FALSE)
            } else {
                # Quoted values and lexer-recovered calls can lack native choices.
                values <- if (same_call) console_package_items(reply$result, call, "argument_value")
                if (!length(values)) values <- languageserver:::arg_value_completion(uri, workspace,
                    document, point, token, call$token, call$package, exported_only = call$accessor != ":::")
            }
            arguments <- c(parameters, values)
            if (value_mode) {
                name <- console_value_argument(vapply(signature, console_argument_name, character(1)),
                    params$rConsoleArgument, params$rConsoleValueTags)
                arguments <- Filter(function(item) nzchar(name) && identical(item$detail, paste0("value for ", name)), arguments)
                # 0.3.22 supplies package names without quoted-string edits.
                # Use its own inventory only for a matched loader parameter.
                if (is.null(source) && identical(params$rConsolePackageLoader, "quoted") &&
                    !exists("completion_quoted_packages", asNamespace("languageserver"), inherits = FALSE) &&
                    name %in% switch(call$token, library = c("package", "help"),
                        p_load = c("...", "char"), "package") && grepl("^[[:alnum:].]*$", token))
                    arguments <- c(arguments, languageserver:::package_completion(token))
            }
            # A local or live function named like a loader owns its choices.
            # Preserve ordinary namespace suggestions in expression positions.
            shadowed_loader <- !is.null(source) && !is.null(params$rConsolePackageLoader)
            other <- Filter(function(item) !console_is_argument_item(item) &&
                !(shadowed_loader && identical(item$data$type, "package") && !endsWith(item$label, "::")),
                reply$result$items)
            reply$result$items <- c(arguments, other)
        }
    }
    # Bound per-candidate argument matching even for a large restored signature.
    if (!is.null(call)) {
        nmax <- languageserver:::lsp_settings$get("max_completions")
        if (length(reply$result$items) > nmax) {
            reply$result$items <- head(reply$result$items, nmax)
            reply$result$isIncomplete <- TRUE
        }
    }
    # Validate each proposed name using R's matching rules. Positional values,
    # partial tags and pipe insertion can make an otherwise unused name invalid.
    if (!is.null(call) && !is.null(params$rConsoleArgumentTags) && !isTRUE(source$unknown) &&
        (!native_arguments || !is.null(signature))) {
        reply$result$items <- console_valid_argument_items(reply$result$items,
            params$rConsoleArgumentTags, signature)
    }
    if (isTRUE(attr(reply$result$items, "arguments_exhausted"))) {
        reply$result$rConsoleArgumentsExhausted <- TRUE
        reply$result$items <- list()
        reply$result$isIncomplete <- FALSE
    }
    if (!static_analysis && !is.null(params$rConsoleSubscriptClass)) {
        reply$result$items <- c(reply$result$items,
            console_subscript_completion(params, workspace, uri))
    }
    if (isTRUE(params$rConsoleEmptyPipe)) {
        # With no token, ordinary LSP completion omits workspace functions.
        nmax <- languageserver:::lsp_settings$get("max_completions")
        symbols <- languageserver:::workspace_completion(workspace, "", snippet_support = TRUE, limit = nmax, uri = uri)
        candidates <- c(reply$result$items, symbols)
        functions <- Filter(function(item) identical(item$kind, languageserver:::CompletionItemKind$Function), candidates)
        reply$result$items <- head(functions, nmax)
        reply$result$isIncomplete <- length(functions) > nmax ||
            isTRUE(attr(symbols, "truncated")) ||
            isTRUE(reply$result$isIncomplete)
    }
    reply
}

# Keep languageserver's asynchronous parse/metadata scheduling. Pending requests
# re-enter this handler; the proxy changes only delivery of the final response.
console_native_completion <- server$request_handlers[["textDocument/completion"]]
server$request_handlers[["textDocument/completion"]] <- function(self, id, params) {
    # Runtime documents already mask unsubmitted definitions. Ordinary
    # completions need no console validation, scheduling or reply proxy.
    if (!isTRUE(params$rConsoleStaticAnalysis) && is.null(params$rConsoleCall) &&
        is.null(params$rConsoleSubscriptClass) && !isTRUE(params$rConsoleEmptyPipe)) {
        return(console_native_completion(self, id, params))
    }
    if (isTRUE(params$rConsoleStaticAnalysis)) {
        uri <- languageserver:::uri_escape_unicode(params$textDocument$uri)
        document <- self$get_workspace(uri)$documents$get(uri)
        if (!is.null(document) && !identical(document$version, document$parse_data$version)) {
            # Native completion can answer literal contexts before parsing.
            # Our binding-safety check needs current source even for an empty
            # response. Share the native parse queue, cancellation and replay;
            # never repair or synchronously parse the draft in this adapter.
            languageserver:::enqueue_latest_reply(self, uri, "textDocument/completion",
                list(id = id, version = document$version, params = params))
            return(invisible(NULL))
        }
    }
    proxy <- as.list(self)
    proxy$deliver <- function(reply) {
        if (inherits(reply, "Response")) {
            reply <- tryCatch(console_supplement_completion(reply, self, params), error = function(error) {
                # Do not log exceptions containing user source. Even logging
                # failure must not prevent delivery of the safe response.
                try(languageserver:::logger$info("console completion supplement failed"), silent = TRUE)
                console_unverified_completion(reply)
            })
        }
        self$deliver(reply)
    }
    console_native_completion(proxy, id, params)
}
