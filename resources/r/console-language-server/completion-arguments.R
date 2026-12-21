# Console argument matching and literal-value fallbacks. Never evaluate user source.
console_call_identity <- function(source) {
    if (!is.character(source) || length(source) != 1L) return(NULL)
    parsed <- tryCatch(parse(text = source, keep.source = FALSE), error = function(e) NULL)
    if (length(parsed) != 1L) return(NULL)
    head <- parsed[[1L]]
    if (is.symbol(head)) return(list(token = as.character(head), package = NULL, accessor = ""))
    if (is.call(head) && length(head) == 3L &&
        (identical(head[[1L]], quote(`::`)) || identical(head[[1L]], quote(`:::`))) &&
        is.symbol(head[[2L]]) && is.symbol(head[[3L]])) {
        return(list(token = as.character(head[[3L]]), package = as.character(head[[2L]]),
                    accessor = as.character(head[[1L]])))
    }
    if (is.call(head) && length(head) == 3L &&
        (identical(head[[1L]], quote(`$`)) || identical(head[[1L]], quote(`@`))) && is.symbol(head[[3L]])) {
        return(list(token = as.character(head[[3L]]), package = NULL, accessor = as.character(head[[1L]])))
    }
    if (is.call(head) && length(head) == 3L && identical(head[[1L]], quote(`[[`))) {
        # A selector can be a number or a binding. Keep the entire call head
        # as its identity without looking up the index in this process.
        return(list(token = source, package = NULL, accessor = "[["))
    }
    NULL
}

console_is_argument_item <- function(item) {
    !is.null(item$data$parameter) ||
        identical(item$data$type, "member_value") ||
        isTRUE(grepl("(parameter|argument_value)$", item$data$type)) ||
        identical(item$detail, "parameter") ||
        (is.character(item$detail) && startsWith(item$detail, "value for "))
}

console_is_member_argument <- function(item) {
    (identical(item$data$type, "member") && !is.null(item$data$parameter)) ||
        identical(item$data$type, "member_value")
}

console_argument_name <- function(item) {
    if (!is.null(item$data$uri)) {
        parsed <- tryCatch(parse(text = item$label)[[1L]], error = function(e) NULL)
        if (is.symbol(parsed)) return(as.character(parsed))
    }
    item$label
}

console_source_signature <- function(source, uri, parameters = list()) {
    # A lexical binding can shadow a package function without revealing its
    # signature. NULL means unknown; list() means a known zero-argument function.
    if (isTRUE(source$unknown)) return(NULL)
    labels <- vapply(parameters, console_argument_name, character(1))
    lapply(names(source$formals), function(name) {
        # Keep the server's edit for each verified formal. Aliases, incomplete
        # declarations and live functions can have no LSP parameter items.
        i <- match(name, labels)
        if (!is.na(i)) return(parameters[[i]])
        spelling <- paste(deparse(as.name(name), backtick = TRUE), collapse = "")
        list(label = spelling, kind = languageserver:::CompletionItemKind$Variable,
            detail = "parameter", insertText = if (name == "...") "..." else paste0(spelling, " = "),
            data = list(type = "parameter", uri = uri))
    })
}

# A truncated list cannot establish a complete signature or set of choices.
console_package_items <- function(result, call, type) {
    if (isTRUE(result$isIncomplete)) return(list())
    Filter(function(item) identical(item$data$type, type) &&
        identical(item$data$funct, call$token) && !is.null(item$data$package) &&
        (is.null(call$package) || identical(item$data$package, call$package)), result$items)
}

# The console checks supplied tags against the entire signature. Native
# parameter items already supply that list for a complete, unfiltered reply.
console_package_signature <- function(result, call, document, point, uri, workspace) {
    if (!nzchar(document$detect_token(point, forward = FALSE)$token)) {
        parameters <- console_package_items(result, call, "parameter")
        if (length(parameters)) return(parameters)
    }
    signature <- languageserver:::arg_completion(uri, workspace, point, "", call$token,
        call$package, exported_only = call$accessor != ":::")
    if (length(signature)) return(signature)
    # Missing and zero-argument functions both return no parameter items.
    declaration <- workspace$get_signature(call$token, call$package,
        exported_only = call$accessor != ":::", uri = uri)
    if (is.character(declaration) && length(declaration) == 1L &&
        grepl("\\(\\s*\\)$", trimws(declaration))) list() else NULL
}

# Native constructor/S3 items already carry their complete signature. Reuse
# that evidence instead of resolving the receiver and its constructor again.
# The native signature parser handles quoted names; defaults remain inert.
console_native_signature <- function(items, uri) {
    for (item in items) {
        formals <- item$data$s3$method$formals
        if (!is.null(formals)) return(console_source_signature(list(formals = formals), uri))
        declaration <- item$data$signature
        if (!console_is_member_argument(item) ||
            !is.character(declaration) || length(declaration) != 1L || is.na(declaration) ||
            nchar(declaration, type = "bytes") > 65536L ||
            !exists("signature_info", asNamespace("languageserver"), inherits = FALSE)) next
        names <- languageserver:::signature_info(declaration)$names
        definition <- console_parse_signature(paste0("function(", paste(names, collapse = ","), ")"))
        if (!is.null(definition)) return(console_source_signature(list(formals = definition[[2L]]), uri))
    }
    NULL
}

# Keep native edits and extra constructor slots. The native provider can omit
# dots and count forwarded dots as a positional argument. Restore the matching
# formals in declaration order before applying the console's full-call checks.
console_member_parameters <- function(items, signature, tags, token) {
    parameter <- vapply(items, function(item)
        identical(item$data$type, "member") && !is.null(item$data$parameter), logical(1))
    parameters <- lapply(items[parameter], function(item) {
        item$detail <- "parameter"
        item
    })
    if (!is.null(tags) && length(signature)) {
        formals <- vapply(signature, console_argument_name, character(1))
        labels <- vapply(parameters, console_argument_name, character(1))
        index <- match(formals, labels)
        present <- !is.na(index)
        signature[present] <- parameters[index[present]]
        forwarded <- "..." %in% unlist(tags, use.names = FALSE)
        restore <- (formals == "..." | forwarded) & languageserver:::match_with(formals, token)
        parameters <- c(signature[present | restore], parameters[!labels %in% formals])
    }
    c(parameters, items[!parameter])
}

# Use the whole call's tags so exact matches can disambiguate a partial tag.
# TRUE marks the cursor's argument; all other values are inert NULL syntax.
console_value_argument <- function(formal_names, tag, tags) {
    if (is.null(tags)) {
        parsed <- tryCatch(parse(text = tag)[[1L]], error = function(e) NULL)
        name <- if (is.symbol(parsed) || is.character(parsed)) as.character(parsed) else ""
        return(if (name %in% formal_names) name else "")
    }
    supplied <- vapply(tags, function(value) {
        if (is.null(value)) return(if (nzchar(tag)) paste0(tag, " = TRUE") else "TRUE")
        if (nzchar(value)) paste0(value, " = NULL") else "NULL"
    }, character(1))
    definition <- function() NULL
    formals(definition) <- as.pairlist(setNames(rep(list(NULL), length(formal_names)), formal_names))
    matched <- tryCatch(suppressWarnings(match.call(definition,
        parse(text = paste0(".fn(", paste(supplied, collapse = ", "), ")"))[[1L]], expand.dots = FALSE)),
        error = function(e) NULL)
    args <- as.list(matched)[-1L]
    # With expand.dots = FALSE, R groups variadic arguments in a pairlist.
    if (!nzchar(tag) && any(vapply(args[["..."]], identical, logical(1), TRUE))) return("...")
    matched_name <- names(args)[vapply(args, identical, logical(1), TRUE)]
    if (length(matched_name) == 1L && matched_name %in% formal_names) matched_name else ""
}

console_valid_argument_items <- function(items, tags, signature) {
    is_value <- function(item) is.character(item$detail) && startsWith(item$detail, "value for ")
    is_parameter <- function(item) identical(item$detail, "parameter") ||
        (!is.null(item$data$parameter) && identical(item$kind, languageserver:::CompletionItemKind$Variable))
    if (is.null(signature)) return(items)
    forwarded_dots <- "..." %in% unlist(tags, use.names = FALSE)
    formal_names <- unique(vapply(signature, console_argument_name, character(1)))
    # An empty filtered parameter list is not evidence of exhaustion. Use the
    # full signature and count supplied slots (including implicit pipe input).
    # Unknown signatures and dots must retain ordinary expression completion.
    supplied_count <- sum(vapply(tags, function(tag) !is.null(tag) && !identical(tag, "..."), logical(1)))
    if (!"..." %in% formal_names &&
        sum(vapply(tags, is.null, logical(1))) == 1L && supplied_count >= length(formal_names)) {
        return(structure(list(), arguments_exhausted = TRUE))
    }
    if (!length(formal_names)) return(items)
    definition <- function() NULL
    formals(definition) <- as.pairlist(setNames(rep(list(NULL), length(formal_names)), formal_names))
    cursor_slot <- which(vapply(tags, is.null, logical(1))) + 1L
    if (length(cursor_slot) != 1L) return(items)
    supplied <- vapply(tags, function(tag) {
        if (is.null(tag)) "TRUE" else if (nzchar(tag)) paste0(tag, " = NULL") else "NULL"
    }, character(1))
    syntax <- tryCatch(as.list(parse(text = paste0(".fn(", paste(supplied, collapse = ", "), ")"))[[1L]]),
        error = function(e) NULL)
    if (is.null(syntax)) return(items)
    if (is.null(names(syntax))) names(syntax) <- rep("", length(syntax))
    # Values insert an unnamed argument. Match its actual destination once,
    # rather than offering defaults from already-bound or later parameters.
    positional <- tryCatch(suppressWarnings(match.call(definition = definition,
        call = as.call(syntax), expand.dots = FALSE)), error = function(e) NULL)
    positional <- as.list(positional)[-1L]
    value_name <- names(positional)[vapply(positional, identical, logical(1), TRUE)]
    # Treat supplied positional values as filled arguments for completion.
    # R permits named insertion to rematch them, but that is not a useful
    # default suggestion. Forwarded dots have unknown contents and bindings.
    supplied_names <- if (forwarded_dots) character() else
        setdiff(names(positional)[!vapply(positional, identical, logical(1), TRUE)], "...")
    Filter(function(item) {
        if (is_value(item)) return(length(value_name) == 1L &&
            identical(item$detail, paste0("value for ", value_name)))
        if (!is_parameter(item)) return(TRUE)
        name <- console_argument_name(item)
        if (name == "...") return(TRUE)
        if (name %in% c(names(syntax), supplied_names)) return(FALSE)
        if (forwarded_dots) return(TRUE)
        candidate <- syntax
        names(candidate)[cursor_slot] <- name
        tryCatch({
            suppressWarnings(match.call(definition = definition, call = as.call(candidate), expand.dots = FALSE))
            TRUE
        }, error = function(e) FALSE)
    }, items)
}
